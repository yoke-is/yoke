import importlib.util
import json
import fcntl
import shlex
import subprocess
import sys
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location('scan', Path(__file__).parents[1] / 'instructions-scan.py')
scan = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scan)


class ScanTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.support = self.root / 'support'
        self.outbox = self.root / 'outbox'
        self.evidence = self.support / 'instruction-research/2026-12-14.json'
        self.evidence.parent.mkdir(parents=True)
        self.proposals = self.root / 'proposals.json'
        self.evidence.write_text(json.dumps({'date': '2026-12-14', 'results': [{'url': 'https://agents.md'}]}))
        self.update = {'target': 'default', 'replace': None, 'text': 'Run relevant checks.',
                       'why': 'Keep commands accurate.', 'source': 'https://agents.md'}
        self.proposals.write_text(json.dumps({'updates': [self.update]}))

    def publish(self):
        return scan.publish(self.support, self.outbox, self.evidence, self.proposals)

    def test_publish_feeds_review_list_and_outbox_without_applying(self):
        target = self.root / 'AGENTS.md'
        target.write_text('Keep original.')
        self.update['target'] = str(target)
        (self.support / 'projects.json').write_text(json.dumps({'projects': [{'folder': str(self.root), 'kitchen': {'host': 'local'}}]}))
        self.proposals.write_text(json.dumps({'updates': [self.update]}))
        result = self.publish()
        self.assertEqual(result['count'], 1)
        self.assertEqual(target.read_text(), 'Keep original.')
        saved = json.loads((self.support / 'instruction-updates/2026-12-14.json').read_text())
        self.assertEqual(saved['updates'], [{**self.update, 'target': str(target.resolve())}])
        post = Path(result['post']).read_text()
        self.assertTrue(post.startswith('1 recommended updates to your agents.md files'))
        self.assertTrue(post.endswith('Will you accept or skip each update in Settings → Agents?\n'))
        self.assertIn('https://agents.md', post)
        with self.assertRaises(scan.ScanError):
            self.publish()

    def test_rejects_fabricated_research_location_and_unregistered_targets(self):
        outside = self.root / 'fabricated.json'
        outside.write_text(self.evidence.read_text())
        with self.assertRaises(scan.ScanError):
            scan.publish(self.support, self.outbox, outside, self.proposals)
        target = self.root / 'CLAUDE.md'
        target.write_text('Original.')
        self.update['target'] = str(target)
        self.proposals.write_text(json.dumps({'updates': [self.update]}))
        with self.assertRaises(scan.ScanError):
            self.publish()
        self.assertEqual(target.read_text(), 'Original.')

    def test_symlink_cannot_escape_registered_project_and_ticket_failure_is_safe(self):
        project = self.root / 'project'
        project.mkdir()
        outside = self.root / 'CLAUDE.md'
        outside.write_text('Original.')
        link = project / 'CLAUDE.md'
        link.symlink_to(outside)
        (self.support / 'projects.json').write_text(json.dumps({'projects': [{'folder': str(project), 'kitchen': {'host': 'local'}}]}))
        self.update['target'] = str(link)
        self.proposals.write_text(json.dumps({'updates': [self.update]}))
        with self.assertRaises(scan.ScanError):
            self.publish()
        template = self.root / 'ticket.md'
        template.write_text('Compare locally.')
        with self.assertRaises(scan.ScanError) as error:
            scan.scheduled(self.support, self.outbox, template,
                ticket=Mock(side_effect=OSError('private detail')))
        self.assertNotIn('private detail', str(error.exception))

    def test_scheduled_tickets_the_agent_to_search_with_its_own_tool(self):
        ticket = Mock()
        result = scan.scheduled(self.support, self.outbox, Path(scan.__file__).with_name('instructions-scan-ticket.md'),
                                ticket=ticket, today='2026-12-14')
        self.assertEqual(result, {'state': 'queued', 'research': str(self.evidence)})
        ticket.assert_called_once()
        argv = ticket.call_args.args[0]
        self.assertEqual(argv[:4], ['kitchen', 'ticket', '--', 'sous'])
        body = argv[4]
        self.assertIn('your own web search tool', body)
        self.assertIn('Search query: Latest useful best practices for AGENTS.md and CLAUDE.md', body)
        self.assertIn('Use the search query below verbatim and run no other search.', body)
        self.assertIn('Research date: 2026-12-14', body)
        self.assertIn('Apply nothing', body)
        self.assertNotIn('Exa', body)
        # The command it is given publishes what it wrote, as is.
        command = body.split('Publish with: ')[1].strip().replace('YOUR_QUOTED_PROPOSALS_FILE', shlex.quote(str(self.proposals)))
        out = subprocess.run(shlex.split(command), capture_output=True, text=True, timeout=20)
        self.assertEqual(json.loads(out.stdout)['state'], 'published', out.stderr)

    def test_empty_scan_posts_nothing(self):
        self.proposals.write_text('{"updates": []}')
        self.assertEqual(self.publish()['state'], 'no-updates')
        self.assertFalse((self.support / 'instruction-updates').exists())
        self.assertFalse(self.outbox.exists())

    def test_refuses_wrong_targets_unsourced_or_oversized_proposals(self):
        for change in ({'target': '/tmp/README.md'}, {'source': 'https://unresearched.example'}, {'text': ''}):
            self.proposals.write_text(json.dumps({'updates': [{**self.update, **change}]}))
            with self.assertRaises(scan.ScanError):
                self.publish()
        self.proposals.write_text(json.dumps({'updates': [self.update] * 8}))
        with self.assertRaises(scan.ScanError):
            self.publish()
        self.assertFalse((self.support / 'instruction-updates').exists())

    def test_existing_publication_lock_is_preserved(self):
        self.support.mkdir(exist_ok=True)
        lock = self.support / 'instruction-scan-publish.lock'
        lock.write_text('another run')
        with lock.open('a') as held:
            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaises(scan.ScanError):
                self.publish()
        self.assertEqual(lock.read_text(), 'another run')
        self.assertFalse(self.outbox.exists())

    def test_process_exit_releases_publication_lock(self):
        self.support.mkdir(exist_ok=True)
        lock = self.support / 'instruction-scan-publish.lock'
        subprocess.run([sys.executable, '-c',
                        'import fcntl,os,sys; f=open(sys.argv[1],"a"); fcntl.flock(f,fcntl.LOCK_EX); os._exit(0)',
                        str(lock)], check=True, timeout=5)
        self.assertEqual(self.publish()['state'], 'published')

    def test_announced_scan_is_not_reposted_from_claimed_or_sent(self):
        for folder in ('claimed', 'sent'):
            post = self.outbox / folder / 'instructions-scan-2026-12-14.md'
            post.parent.mkdir(parents=True, exist_ok=True)
            post.write_text('Already handled.')
            with self.assertRaises(scan.ScanError):
                self.publish()
            post.unlink()

    def test_partial_publish_retries_identical_proposals_only(self):
        original = scan.atomic
        with patch.object(scan, 'atomic', wraps=original) as write:
            def fail_post(path, text):
                if path.suffix == '.md':
                    raise OSError('disk full')
                original(path, text)
            write.side_effect = fail_post
            with self.assertRaises(OSError):
                self.publish()
        self.update['text'] = 'Different.'
        self.proposals.write_text(json.dumps({'updates': [self.update]}))
        with self.assertRaises(scan.ScanError):
            self.publish()
        self.update['text'] = 'Run relevant checks.'
        self.proposals.write_text(json.dumps({'updates': [self.update]}))
        self.assertEqual(self.publish()['state'], 'published')


if __name__ == '__main__':
    unittest.main()
