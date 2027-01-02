import hashlib
from pathlib import Path
import re
import shutil
import subprocess
import sys

root = Path.cwd()
source = root / 'src-tauri'
logs = root / '.proof-results'
logs.mkdir(exist_ok=True)
names = [
    'tests::a_resumed_link_request_stays_with_its_first_result',
    'tests::a_link_made_as_stop_comes_is_given_and_logged_only_after_resume',
    'tests::an_unconfirmed_link_result_is_refused_without_another_attempt',
    'tests::a_link_attempt_starts_only_when_its_result_can_be_saved',
    'tests::a_resumed_answer_request_keeps_its_first_result_when_the_answer_moves',
]
test = ['cargo', 'test', '--locked', '--features', 'dev-tools,update-e2e', '--lib', '--']

def run(name, command, expected=0):
    result = subprocess.run(command, cwd=source, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, text=True, timeout=3300)
    (logs / (name + '.log')).write_text(result.stdout)
    print(name, 'exit', result.returncode, flush=True)
    print('\n'.join(result.stdout.splitlines()[-90:]), flush=True)
    if result.returncode != expected:
        raise RuntimeError(name + ' did not finish as expected')
    return result.stdout

paths = ['src-tauri/src/lib.rs', 'src-tauri/src/chat/secret_link.rs']
originals = {p: (root / p).read_bytes() for p in paths}
try:
    for p in paths:
        data = subprocess.check_output(['git', 'show', sys.argv[1] + ':' + p])
        (root / p).write_bytes(data)
    red = run('main-red', [*test, '--exact', *names[:2]], expected=101)
    if not all(s in red for s in ['running 2 tests', 'no different result is given', 'left: (None, 0)']):
        raise RuntimeError('main did not fail both behavior assertions')
finally:
    for p, data in originals.items():
        (root / p).write_bytes(data)
run('fmt', ['cargo', 'fmt', '--check'])
run('clippy', ['cargo', 'clippy', '--locked', '--all-targets', '--features',
               'dev-tools,update-e2e', '--', '-D', 'warnings'])
green = run('focused', [*test, '--exact', *names])
if '5 passed; 0 failed' not in green:
    raise RuntimeError('all five focused tests must run')
related = ['chat::secret_link::', 'every_',
    'tests::an_agents_outbox_file_makes_the_link_the_share_dialog_shows',
    'tests::an_agents_link_to_its_answer_opens_that_answer_alone',
    'tests::an_agent_is_given_the_address_the_owner_already_copied',
    'tests::an_agents_link_for_anyone_hides_the_projects_people',
    'tests::an_agents_link_finds_a_task_or_an_epic_by_the_id_people_see',
    'tests::an_agent_gets_no_link_in_a_project_someone_else_hosts']
run('related', [*test, *related, '--skip', 'yoked::'])
match = re.search(r'Running unittests src/lib.rs \(([^)]+)\)', green)
if not match:
    raise RuntimeError('the test program was not named')
program = Path(match.group(1))
if not program.is_absolute():
    program = source / program
copy = logs / 'first-result-tests'
shutil.copy2(program, copy)
(logs / 'test-program-sha256.txt').write_text(hashlib.sha256(copy.read_bytes()).hexdigest())
for n in range(1, 21):
    text = run('stress-' + str(n), [str(copy), '--exact', '--test-threads=4', *names])
    if '5 passed; 0 failed' not in text:
        raise RuntimeError('every stress run must execute all five tests')
subprocess.run(['git', 'diff', '--exit-code', '--', *paths], check=True)

result = subprocess.run(["npm", "run", "test:affected"], cwd=root, timeout=3300)
raise SystemExit(result.returncode)
