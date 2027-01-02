import hashlib
from pathlib import Path
import re
import shutil
import subprocess
import sys
root=Path.cwd(); source=root/'src-tauri'; logs=root/'.proof-results'; logs.mkdir(exist_ok=True)
review=[
 'tests::a_link_stopped_before_creation_can_resume_the_same_request',
 'tests::a_link_retried_after_a_relay_failure_keeps_its_prepared_address',
 'tests::a_resumed_answer_request_keeps_its_first_result_when_the_answer_moves',
 'tests::an_agents_link_to_its_answer_opens_that_answer_alone',
]
focused=review+[
 'tests::a_resumed_link_request_stays_with_its_first_result',
 'tests::a_link_made_as_stop_comes_is_given_and_logged_only_after_resume',
 'tests::an_unconfirmed_link_result_is_refused_without_another_attempt',
 'tests::a_link_attempt_starts_only_when_its_result_can_be_saved',
 'tests::a_prepared_link_is_never_replaced_while_finishing_it',
]
args=['cargo','test','--locked','--features','dev-tools,update-e2e','--lib','--','--exact']
def run(name,command,expected=0):
 result=subprocess.run(command,cwd=source,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True,timeout=1800)
 (logs/(name+'.log')).write_text(result.stdout)
 print(name,'exit',result.returncode,flush=True); print('\n'.join(result.stdout.splitlines()[-110:]),flush=True)
 if result.returncode!=expected: raise RuntimeError(name+' did not finish as expected')
 return result.stdout
mode=sys.argv[1]
if mode=='red':
 paths=['src/lib.rs','src/chat/secret_link.rs','src/item_shares.rs']
 originals={path:(source/path).read_bytes() for path in paths}
 try:
  for path in paths: (source/path).write_bytes(subprocess.check_output(['git','show',sys.argv[2]+':src-tauri/'+path]))
  text=run('review-red-corrected',[*args,*review],101)
  assert 'running 4 tests' in text and '4 failed' in text
  for name in review: assert 'test '+name+' ... FAILED' in text
  for message in ['an unstarted request can resume','a confirmed retry can finish the prepared link','a moved answer does not replace the first result',"a new outbox file cannot replace this owner request's first result"]: assert message in text
 finally:
  for path,data in originals.items(): (source/path).write_bytes(data)
elif mode=='green':
 text=run('focused-final',[*args,*focused])
 assert 'running 9 tests' in text and '9 passed; 0 failed' in text
 match=re.search(r'Running unittests src/lib.rs \(([^)]+)\)',text)
 assert match,'compiled test program was not named'
 program=Path(match.group(1)); program=program if program.is_absolute() else source/program
 copy=logs/'first-result-tests'; shutil.copy2(program,copy)
 (logs/'program-sha256.txt').write_text(hashlib.sha256(copy.read_bytes()).hexdigest())
elif mode=='stress':
 for n in range(1,21):
  text=run('stress-final-'+str(n),[str(logs/'first-result-tests'),'--exact','--test-threads=4',*focused])
  assert '9 passed; 0 failed' in text
else: raise RuntimeError('unknown proof mode')
