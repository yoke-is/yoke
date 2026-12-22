import importlib.util
import json
import fcntl
import subprocess
import sys
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location('scan', Path(__file__).parents[1] / 'instructions-scan.py')
scan = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scan)


SETUP = {'cli': '/usr/bin/false', 'vault': 'Example', 'item': 'Exa key'}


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

    def test_missing_key_does_not_read_secret_search_or_write(self):
        vault = Mock(return_value=[])
        search = Mock(side_effect=AssertionError('must not search'))
        empty = self.root / 'empty'
        result = scan.research(empty, vault, search, env={}, setup=SETUP)
        self.assertEqual(result, {'state': 'missing-key', 'message': scan.MISSING_KEY})
        self.assertEqual(vault.call_count, 1)
        self.assertEqual(vault.call_args.args[0][0:2], ['item', 'list'])
        search.assert_not_called()
        self.assertFalse(empty.exists())

    def test_key_read_once_and_only_public_results_persist(self):
        vault = Mock(side_effect=[[{'title': 'Exa key'}], {'fields': [{'id': 'credential', 'value': 'fake-secret'}]}])
        search = Mock(return_value=[{'title': 'Guide', 'url': 'https://agents.md', 'text': 'Use focused instructions.'}])
        result = scan.research(self.support, vault, search, '2026-12-14', env={}, setup=SETUP)
        self.assertEqual(vault.call_count, 2)
        search.assert_called_once_with('fake-secret')
        text = Path(result['research']).read_text()
        self.assertNotIn('fake-secret', text)
        self.assertIn('Use focused instructions.', text)

    def test_empty_credential_stops_without_search(self):
        vault = Mock(side_effect=[[{'title': 'Exa key'}], {'fields': [{'id': 'credential', 'value': ''}]}])
        search = Mock()
        with self.assertRaises(scan.ScanError):
            scan.research(self.support, vault, search, env={}, setup=SETUP)
        search.assert_not_called()

    def test_only_the_configured_item_in_the_configured_vault_counts(self):
        vault = Mock(return_value=[{'title': 'Another key'}])
        self.assertFalse(scan.has_key(vault, SETUP))
        self.assertEqual(vault.call_args.args[0], ['item', 'list', '--vault', 'Example', '--format', 'json'])

    def test_env_key_is_used_without_setup_or_vault(self):
        search = Mock(return_value=[])
        result = scan.research(self.support, Mock(side_effect=AssertionError('no vault')), search,
                               '2026-12-14', env={'EXA_API_KEY': ' env-secret '})
        search.assert_called_once_with('env-secret')
        self.assertEqual(result['state'], 'researched')
        self.assertTrue(scan.key_present(env={'EXA_API_KEY': 'env-secret'}))

    def test_setup_file_names_the_cli_vault_and_item(self):
        path = self.root / 'instruction-scan.json'
        with self.assertRaises(scan.ScanError) as missing:
            scan.load_setup(path)
        self.assertEqual(str(missing.exception), scan.NOT_SET_UP)
        for bad in ['not json', '[]', json.dumps({**SETUP, 'cli': 'relative/cli'}), json.dumps({**SETUP, 'item': ''})]:
            path.write_text(bad)
            with self.assertRaises(scan.ScanError) as error:
                scan.load_setup(path)
            self.assertEqual(str(error.exception), scan.BAD_SETUP)
        path.write_text(json.dumps(SETUP))
        self.assertEqual(scan.load_setup(path), SETUP)

    def test_configured_cli_is_run_with_the_configured_vault(self):
        cli = self.root / 'vault-cli'
        log = self.root / 'args'
        cli.write_text('#!/bin/sh\nprintf "%s\\n" "$@" > "' + str(log) + '"\necho \'[{"title":"Exa key"}]\'\n')
        cli.chmod(0o755)
        setup = {**SETUP, 'cli': str(cli)}
        self.assertTrue(scan.key_present(env={}, setup=setup))
        self.assertEqual(log.read_text().split(), ['item', 'list', '--vault', 'Example', '--format', 'json'])
        with self.assertRaises(scan.ScanError) as error:
            scan.vault_for({**SETUP, 'cli': str(self.root / 'absent')})(['item', 'list'])
        self.assertEqual(str(error.exception), scan.VAULT_ERROR)

    def test_search_uses_only_fixed_public_query_and_safe_errors(self):
        response = Mock()
        response.read.return_value = b'{"results": [{"url": "https://agents.md", "text": "A"}], "secret": "ignored"}'
        response.__enter__ = Mock(return_value=response)
        response.__exit__ = Mock(return_value=False)
        with patch.object(scan, 'open_search', return_value=response) as request:
            result = scan.search('fake-secret')
        sent = request.call_args.args[0]
        self.assertEqual(json.loads(sent.data)['query'], scan.QUERY)
        self.assertEqual(sent.get_header('X-api-key'), 'fake-secret')
        self.assertNotIn('fake-secret', json.dumps(result))
        with patch.object(scan, 'open_search', side_effect=OSError('fake-secret')):
            with self.assertRaises(scan.ScanError) as error:
                scan.search('fake-secret')
        self.assertNotIn('fake-secret', str(error.exception))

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
                prepare=Mock(return_value={'state': 'researched', 'sources': 1, 'research': str(self.evidence)}),
                ticket=Mock(side_effect=OSError('private detail')))
        self.assertNotIn('private detail', str(error.exception))

    def test_scheduled_missing_key_never_tickets_an_agent(self):
        ticket = Mock()
        result = scan.scheduled(self.support, self.outbox, self.root / 'missing-template',
                                prepare=Mock(return_value={'state': 'missing-key', 'message': scan.MISSING_KEY}), ticket=ticket)
        self.assertEqual(result['state'], 'missing-key')
        ticket.assert_not_called()

    def test_scheduled_tickets_completed_public_research_without_reading_key_again(self):
        template = self.root / 'ticket.md'
        template.write_text('Compare instructions locally; apply nothing.')
        ticket = Mock()
        prepared = Mock(return_value={'state': 'researched', 'sources': 1, 'research': str(self.evidence)})
        result = scan.scheduled(self.support, self.outbox, template, prepare=prepared, ticket=ticket)
        self.assertEqual(result['state'], 'queued')
        prepared.assert_called_once_with(self.support)
        argv = ticket.call_args.args[0]
        self.assertEqual(argv[:4], ['kitchen', 'ticket', '--', 'sous'])
        self.assertIn('Do not read the key or search again', argv[4])
        self.assertIn('apply nothing', argv[4])
        self.assertNotIn('fake-secret', argv[4])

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

    def test_search_rejects_bad_shapes_and_oversized_responses(self):
        for raw in (b'null', b'[]', b'"string"', b'{"results": null}', b'x' * 1_000_001):
            response = Mock()
            response.read.return_value = raw
            response.__enter__ = Mock(return_value=response)
            response.__exit__ = Mock(return_value=False)
            with patch.object(scan, 'open_search', return_value=response):
                with self.assertRaises(scan.ScanError):
                    scan.search('fake-secret')

    def test_redirect_is_refused_without_forwarding_the_key(self):
        with self.assertRaises(scan.ScanError):
            scan.NoRedirect().redirect_request(None, None, 302, '', {}, 'https://other.example')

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
