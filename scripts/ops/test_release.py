import copy
import importlib.util
import io
import json
import os
import pathlib
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import patch

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[1]


def load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / (name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


deploy = load('deploy_cluster')
remote = load('cluster_remote')
dns = load('certificate_dns')
renew = load('renew_alb_certificate')
CONFIG = json.loads((ROOT / 'deploy/cluster/production.json').read_text())


class FakeCluster:
    def __init__(self, failing=None, active='a', selected=None, config=None):
        self.config = config or CONFIG
        self.sha = 'f' * 40
        self.selected = selected or ['junshi', 'quickreel']
        self.active = active
        self.updated = set()
        self.healthy = {'a': True, 'b': True}
        self.events = []
        self.failing = failing

    def event(self, name, node=None):
        self.events.append((name, node))
        if (name, node) == self.failing:
            raise RuntimeError('injected failure')

    def journal(self, event, **data):
        self.event(event)

    def set_active(self, node):
        if not self.healthy[node]:
            raise AssertionError('Traffic must never target an unhealthy node')
        self.event('switch', node)
        self.active = node
        return 0

    def drain(self, node, since):
        if self.active == node:
            raise AssertionError('Cannot drain the active node')
        self.event('drain', node)

    def activate(self, node):
        if self.active == node:
            raise AssertionError('Cannot update the active node')
        self.healthy[node] = False
        self.event('activate', node)
        self.updated.add(node)
        self.healthy[node] = True

    def verify(self, node):
        self.event('verify', node)
        if not self.healthy[node] or node not in self.updated:
            raise RuntimeError('not verified')

    def shared_cache(self, standby, primary):
        self.event('shared-cache')

    def remote(self, node, action, **kwargs):
        self.event(action, node)

    def readiness(self, node):
        if not self.healthy[node]:
            raise RuntimeError('not ready')

    def recover(self):
        for node in ['a', 'b']:
            if self.healthy[node]:
                self.active = node
                self.event('recovered', node)
                return


class RollingTests(unittest.TestCase):
    def release(self, cluster, build=None):
        deploy.rolling_release(cluster, cluster.active, build or (lambda node: cluster.event('built', node)))

    def test_both_nodes_are_updated_without_updating_the_active_one(self):
        cluster = FakeCluster()
        self.release(cluster)
        events = cluster.events
        self.assertLess(events.index(('built', 'b')), events.index(('activate', 'b')))
        self.assertLess(events.index(('verify', 'b')), events.index(('switch', 'b')))
        self.assertLess(events.index(('drain', 'a')), events.index(('activate', 'a')))
        self.assertEqual(cluster.updated, {'a', 'b'})
        self.assertEqual(cluster.active, 'a')
        self.assertIn(('scheduler', 'a'), events)
        self.assertIn(('scheduler', 'b'), events)

    def test_a_failed_standby_never_receives_customer_traffic(self):
        cluster = FakeCluster(('activate', 'b'))
        with self.assertRaises(RuntimeError):
            self.release(cluster)
        self.assertEqual(cluster.active, 'a')
        self.assertNotIn(('switch', 'b'), cluster.events)
        self.assertNotIn(('activate', 'a'), cluster.events)

    def test_failure_updating_old_primary_keeps_new_standby_serving(self):
        cluster = FakeCluster(('activate', 'a'))
        with self.assertRaises(RuntimeError):
            self.release(cluster)
        self.assertEqual(cluster.active, 'b')
        self.assertTrue(cluster.healthy['b'])
        self.assertNotIn(('scheduler', 'a'), cluster.events)

    def test_build_failure_never_restarts_either_node(self):
        cluster = FakeCluster(('built', 'b'))
        with self.assertRaises(RuntimeError):
            self.release(cluster)
        self.assertEqual(cluster.active, 'a')
        self.assertFalse(cluster.updated)

    def test_unfinished_work_blocks_restart_of_original_primary(self):
        cluster = FakeCluster(('drain', 'a'))
        with self.assertRaises(RuntimeError):
            self.release(cluster)
        self.assertNotIn(('activate', 'a'), cluster.events)
        self.assertTrue(cluster.healthy['a'])

    def test_can_start_with_b_serving_and_restore_a_as_primary(self):
        cluster = FakeCluster(active='b')
        self.release(cluster)
        self.assertIn(('built', 'a'), cluster.events)
        self.assertEqual(cluster.active, 'a')

    def test_quickreel_only_does_not_restart_scheduler(self):
        cluster = FakeCluster(selected=['quickreel'])
        self.release(cluster)
        self.assertFalse(any(event == 'scheduler' for event, _ in cluster.events))


def advisor_config(enabled=True):
    config = copy.deepcopy(CONFIG)
    config['advisor']['enabled'] = enabled
    return config


ADVISOR_ENV = {'NODE_ENV': 'production', 'SCHEDULER_ENABLED': 'false',
               'DATABASE_URL': 'postgresql://' + CONFIG['database']['user'] + ':x@' + CONFIG['database']['host'] + '/' +
                               CONFIG['database']['name'] + '?sslmode=require&sslaccept=strict',
               'TEMPORAL_ADDRESS': CONFIG['advisor']['temporal_address'], 'TEMPORAL_NAMESPACE': CONFIG['advisor']['namespace'],
               'ADVISOR_TASK_QUEUE': CONFIG['advisor']['task_queue']}


class AdvisorReleaseTests(unittest.TestCase):
    def release(self, cluster):
        deploy.rolling_release(cluster, cluster.active, lambda node: cluster.event('built', node))

    def test_worker_is_replaced_after_both_api_nodes_and_the_scheduler(self):
        cluster = FakeCluster(config=advisor_config())
        self.release(cluster)
        events = cluster.events
        worker = CONFIG['advisor']['node']
        other = next(n for n in CONFIG['nodes'] if n != worker)
        self.assertLess(events.index(('activate', 'a')), events.index(('advisor', worker)))
        self.assertLess(events.index(('activate', 'b')), events.index(('advisor', worker)))
        self.assertLess(events.index(('scheduler', 'a')), events.index(('advisor', worker)))
        self.assertLess(events.index(('advisor', other)), events.index(('advisor', worker)), 'standby is checked inactive first')
        self.assertEqual(cluster.active, 'a')

    def test_disabled_advisor_or_quickreel_only_never_touches_the_worker(self):
        for cluster in [FakeCluster(config=advisor_config(False)), FakeCluster(config=advisor_config(), selected=['quickreel'])]:
            self.release(cluster)
            self.assertFalse(any(event == 'advisor' for event, _ in cluster.events))

    def test_worker_failure_keeps_a_healthy_api_serving(self):
        cluster = FakeCluster(('advisor', CONFIG['advisor']['node']), config=advisor_config())
        with self.assertRaises(RuntimeError):
            self.release(cluster)
        self.assertTrue(cluster.healthy[cluster.active])
        self.assertIn(('recovered', cluster.active), cluster.events)

    def test_temporal_must_listen_on_the_worker_node_private_address(self):
        for address in [CONFIG['nodes']['a']['host'] + ':7233', CONFIG['nodes']['b']['private_ip'] + ':7233', '0.0.0.0:7233']:
            config = advisor_config()
            config['advisor']['temporal_address'] = address
            with self.assertRaisesRegex(RuntimeError, 'private address'):
                deploy.validate_config(config)
        deploy.validate_config(advisor_config())

    def test_worker_environment_must_match_production_identity_and_temporal(self):
        remote.validate_advisor_environment(CONFIG, dict(ADVISOR_ENV))
        for key, value in [('DATABASE_URL', ADVISOR_ENV['DATABASE_URL'].replace(CONFIG['database']['user'], 'junshi_temporal')),
                           ('SCHEDULER_ENABLED', 'true'), ('NODE_ENV', 'test'), ('TEMPORAL_NAMESPACE', 'default'),
                           ('TEMPORAL_ADDRESS', 'localhost:7233'), ('DATABASE_URL', ADVISOR_ENV['DATABASE_URL'].replace('sslaccept=strict', ''))]:
            with self.assertRaises(RuntimeError):
                remote.validate_advisor_environment(CONFIG, dict(ADVISOR_ENV, **{key: value}))

    def test_worker_never_runs_on_the_other_node(self):
        other = next(n for n in CONFIG['nodes'] if n != CONFIG['advisor']['node'])
        with patch.object(remote.subprocess, 'call', return_value=0):
            with self.assertRaisesRegex(RuntimeError, 'unexpectedly active'):
                remote.advisor_switch(CONFIG, {'node': other, 'sha': 'f' * 40})
        with patch.object(remote.subprocess, 'call', return_value=3):
            self.assertEqual(remote.advisor_switch(CONFIG, {'node': other, 'sha': 'f' * 40}), {'advisor': 'inactive'})

    def test_incompatible_workflow_code_stops_the_release_before_any_change(self):
        with tempfile.TemporaryDirectory() as directory:
            config = copy.deepcopy(CONFIG)
            config['components']['junshi']['root'] = directory
            sha = 'f' * 40
            dist = pathlib.Path(directory) / 'releases' / sha / 'advisor' / 'dist'
            dist.mkdir(parents=True)
            (dist / 'workflow-bundle.js').write_text('bundle')
            report = json.dumps({'replay_checked': 2, 'failed': [{'workflowId': 'advisor-task-1', 'runId': 'r', 'error': 'Nondeterminism'}]})
            with patch.object(remote, 'environment', return_value=dict(ADVISOR_ENV)), \
                    patch.object(remote.subprocess, 'run', return_value=subprocess.CompletedProcess([], 1, report + '\n', '')):
                with self.assertRaisesRegex(RuntimeError, 'patched'):
                    remote.advisor_replay(config, {'node': CONFIG['advisor']['node'], 'sha': sha})
            ok = json.dumps({'replay_checked': 2, 'failed': []})
            with patch.object(remote, 'environment', return_value=dict(ADVISOR_ENV)), \
                    patch.object(remote.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, ok + '\n', '')):
                self.assertEqual(remote.advisor_replay(config, {'node': CONFIG['advisor']['node'], 'sha': sha})['replay_checked'], 2)

    def test_temporal_probe_uses_the_installed_cli_not_the_running_api(self):
        calls = []
        def execute(command, **kwargs):
            calls.append(command)
            if 'task-queue' in command:
                return json.dumps({'taskQueues': [{'pollers': [{'identity': 'w1'}]}], 'pollers': [{'identity': 'w2'}]})
            return '{}'
        with patch.object(remote, 'execute', side_effect=execute):
            self.assertEqual(remote.temporal_probe(CONFIG['advisor']), {'namespace_ok': True, 'pollers': 2})
        self.assertTrue(all(c[0] == remote.TEMPORAL_CLI for c in calls))
        self.assertIn(CONFIG['advisor']['namespace'], calls[0])
        with patch.object(remote, 'execute', side_effect=RuntimeError('Remote command failed: temporal')):
            self.assertFalse(remote.temporal_probe(CONFIG['advisor'])['namespace_ok'])

    def test_plan_flags_workflow_code_changes(self):
        with patch.object(deploy, 'command', return_value=''):
            self.assertFalse(deploy.workflow_code_changed('a' * 40, 'b' * 40))
        with patch.object(deploy, 'command', return_value='advisor/src/workflows.ts\n'):
            self.assertTrue(deploy.workflow_code_changed('a' * 40, 'b' * 40))
        self.assertTrue(deploy.workflow_code_changed(None, 'b' * 40), 'first worker release counts as changed')


class GuardTests(unittest.TestCase):
    def test_ssh_transport_keeps_idle_connections_alive(self):
        with tempfile.TemporaryDirectory() as tmp:
            cluster = deploy.Cluster(CONFIG, pathlib.Path(tmp), 'test', 'sha', ['junshi'], {'admin': False})
        options = [cluster.transport[i + 1] for i, item in enumerate(cluster.transport) if item == '-o']
        self.assertIn('ServerAliveInterval=30', options)
        self.assertIn('ServerAliveCountMax=6', options)

    def test_transient_ssh_failure_retries_only_read_operations(self):
        cluster = deploy.Cluster.__new__(deploy.Cluster)
        cluster.config = CONFIG
        cluster.selected, cluster.assets = ['junshi'], {'admin': False}
        cluster.deployment_id, cluster.transport, cluster.helper = 'test', [], ''
        failed = subprocess.CompletedProcess([], 255, '', 'temporary connection failure')
        succeeded = subprocess.CompletedProcess([], 0, json.dumps({'ok': True, 'result': {'healthy': True}}), '')
        with patch.object(deploy.subprocess, 'run', side_effect=[failed, succeeded]) as run, patch.object(deploy.time, 'sleep'):
            self.assertEqual(cluster.remote('b', 'inspect'), {'healthy': True})
            self.assertEqual(run.call_count, 2)
        with patch.object(deploy.subprocess, 'run', return_value=failed) as run:
            with self.assertRaises(RuntimeError):
                cluster.remote('b', 'activate')
            self.assertEqual(run.call_count, 1, 'lost mutation responses must not replay a restart')

    def test_an_orphaned_remote_build_blocks_a_second_build(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(remote.fcntl, 'flock', side_effect=BlockingIOError), patch.object(remote, 'build_locked') as build:
                with self.assertRaisesRegex(RuntimeError, 'still running'):
                    remote.build({'runtime_root': directory}, {})
                build.assert_not_called()

    def test_frontend_asset_fallback_to_html_is_a_release_failure(self):
        with patch.object(remote.pathlib.Path, 'read_bytes', return_value=b'<script src="/admin/assets/main.js"></script>'), \
                patch.object(remote, 'local_http', side_effect=[(200, 'text/html', b'<script src="/admin/assets/main.js"></script>'),
                                                               (200, 'text/html', b'wrong SPA fallback')]):
            with self.assertRaisesRegex(RuntimeError, 'SPA HTML'):
                remote.static_check(CONFIG, {'assets': {'admin': True}})

    def test_frontend_wrong_index_is_rejected_even_when_http_200(self):
        with patch.object(remote.pathlib.Path, 'read_bytes', return_value=b'expected admin index'), \
                patch.object(remote, 'local_http', return_value=(200, 'text/html', b'wrong product index')):
            with self.assertRaisesRegex(RuntimeError, 'does not match'):
                remote.static_check(CONFIG, {'assets': {'admin': True}})

    def test_quickreel_quiesce_does_not_stop_military_workers(self):
        with tempfile.TemporaryDirectory() as directory:
            config = copy.deepcopy(CONFIG)
            config['log_directory'] = directory
            source = pathlib.Path(directory) / 'dist'
            source.mkdir()
            (source / 'index.js').write_text('[release] background workers draining')
            logfile = pathlib.Path(directory) / 'junshi-quickreel.log'
            logfile.write_text('')
            commands = []
            def execute(command, **kwargs):
                commands.append(command)
                with logfile.open('a') as stream:
                    stream.write(json.dumps({'pid': 42, 'releaseDrain': True}) + '\n')
                return ''
            with patch.object(remote, 'service_state', return_value={'MainPID': '42', 'WorkingDirectory': directory}), \
                    patch.object(remote, 'execute', side_effect=execute):
                result = remote.quiesce(config, {'selected': ['quickreel']})
            self.assertEqual(result, {'quickreel': 'background-claims-stopped'})
            self.assertEqual(commands, [['systemctl', 'kill', '--kill-who=main', '--signal=SIGUSR2', 'junshi-quickreel']])

    def test_old_process_without_protocol_never_receives_a_terminating_signal(self):
        with tempfile.TemporaryDirectory() as directory:
            source = pathlib.Path(directory) / 'dist'
            source.mkdir()
            (source / 'index.js').write_text('legacy process')
            with patch.object(remote, 'service_state', return_value={'MainPID': '42', 'WorkingDirectory': directory}), \
                    patch.object(remote, 'execute') as execute:
                with self.assertRaisesRegex(RuntimeError, 'bootstrap'):
                    remote.quiesce(CONFIG, {'selected': ['junshi']})
                execute.assert_not_called()

    def test_legacy_hosts_rejected_before_transport(self):
        for host in ['8.136.36.175', '47.98.162.120']:
            config = copy.deepcopy(CONFIG)
            config['nodes']['b']['host'] = host
            with self.assertRaisesRegex(RuntimeError, 'Legacy'):
                deploy.validate_config(config)

    def test_accidental_short_drain_budget_is_rejected(self):
        config = copy.deepcopy(CONFIG)
        config['drain_seconds'] = 5
        with self.assertRaises(RuntimeError):
            deploy.validate_config(config)

    def test_production_database_or_role_cannot_be_used_for_tests(self):
        expected = CONFIG['database']
        for url in ['postgresql://test:x@' + expected['host'] + '/' + expected['name'],
                    'postgresql://' + expected['user'] + ':x@' + expected['host'] + '/' + CONFIG['test_database']]:
            with self.assertRaises(RuntimeError):
                remote.validate_test_values(CONFIG, {'NODE_ENV': 'test', 'DATABASE_URL': url})
        remote.validate_test_values(CONFIG, {'NODE_ENV': 'test', 'DATABASE_URL':
            'postgresql://isolated_test:x@' + expected['host'] + '/' + CONFIG['test_database']})

    def test_world_readable_environment_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / 'environment'
            path.write_text('NODE_ENV="production"\n')
            path.chmod(0o644)
            with self.assertRaises(RuntimeError):
                remote.environment(path)

    def test_source_archive_cannot_escape_or_load_production_env(self):
        for name in ['../escape', '/escape', 'server/.env']:
            with tempfile.TemporaryDirectory() as directory:
                path = pathlib.Path(directory)
                with tarfile.open(path / 'source.tar.gz', 'w:gz') as archive:
                    info = tarfile.TarInfo(name)
                    info.size = 1
                    archive.addfile(info, io.BytesIO(b'x'))
                with self.assertRaises(RuntimeError):
                    remote.safe_extract(path / 'source.tar.gz', path / 'out')

    def test_cleanup_preserves_releases_and_other_runs(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            run = 'cluster-12345678-123456789abc'
            for name in ['builds/' + run, 'builds/another-run', 'releases/previous']:
                (root / name).mkdir(parents=True)
            remote.cleanup({'runtime_root': directory}, {'deployment_id': run})
            self.assertFalse((root / 'builds' / run).exists())
            self.assertTrue((root / 'builds/another-run').exists())
            self.assertTrue((root / 'releases/previous').exists())
            with self.assertRaises(RuntimeError):
                remote.cleanup({'runtime_root': directory}, {'deployment_id': '../another-run'})


class CertificateTests(unittest.TestCase):
    def test_dns_cleanup_will_not_delete_a_record_that_someone_changed(self):
        with tempfile.TemporaryDirectory() as directory:
            domain, validation = 'wxapi.aibuzz.cn', 'public-validation-value'
            env = {'JUNSHI_CERT_ZONE': 'aibuzz.cn', 'JUNSHI_CERT_DOMAINS': json.dumps([domain]),
                   'JUNSHI_CERT_STATE': directory, 'CERTBOT_DOMAIN': domain, 'CERTBOT_VALIDATION': validation}
            state = pathlib.Path(directory) / 'challenges'
            state.mkdir()
            file = state / (dns.hashlib.sha256((domain + validation).encode()).hexdigest() + '.json')
            file.write_text(json.dumps({'id': 'owned-record', 'rr': '_acme-challenge.wxapi', 'validation': validation}))
            with patch.dict(os.environ, env), patch.object(dns.sys, 'argv', ['hook', 'cleanup']), patch.object(dns, 'api') as api:
                api.return_value = {'DomainName': 'aibuzz.cn', 'RR': '_acme-challenge.wxapi', 'Type': 'TXT', 'Value': 'changed'}
                with self.assertRaises(RuntimeError):
                    dns.main()
                self.assertEqual(api.call_count, 1)
                self.assertTrue(file.exists())

    def test_failed_new_certificate_verification_restores_old_binding(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            state = root / 'state'
            live = state / 'config/live/test'
            live.mkdir(parents=True)
            (live / 'fullchain.pem').write_text('-----BEGIN CERTIFICATE-----\nfake\n-----END CERTIFICATE-----\n')
            (live / 'privkey.pem').write_text('fake-private-key')
            config = {'region': 'cn-hangzhou', 'listener_id': 'listener', 'load_balancer_id': 'alb', 'cert_name': 'test',
                      'dns_zone': 'aibuzz.cn', 'domains': ['wxapi.aibuzz.cn'], 'renew_before_days': 35,
                      'verify_ips': ['127.0.0.1'], 'verify_hosts': ['wxapi.aibuzz.cn']}
            (root / 'config.json').write_text(json.dumps(config))
            old = {'expires': renew.time.time() + 86400, 'fingerprint': 'old-fingerprint', 'sans': config['domains']}
            calls = []
            def cloud(product, action, region=None, **kwargs):
                calls.append((action, kwargs))
                if action == 'GetListenerAttribute':
                    return {'LoadBalancerId': 'alb', 'ListenerPort': 443, 'Certificates': [{'CertificateId': 'old'}]}
                if action == 'UploadUserCertificate':
                    return {'CertId': 123, 'RegionId': 'cn-hangzhou'}
                return {}
            argv = ['renew', '--config', str(root / 'config.json'), '--state-dir', str(state)]
            decoded = {'notAfter': 'Feb  2 00:00:00 2030 GMT', 'subjectAltName': [('DNS', 'wxapi.aibuzz.cn')]}
            with patch.object(renew.sys, 'argv', argv), patch.object(renew, 'peer', return_value=old), \
                    patch.object(renew, 'cloud', side_effect=cloud), patch.object(renew.shutil, 'which', return_value='/certbot'), \
                    patch.object(renew.ssl._ssl, '_test_decode_cert', return_value=decoded), \
                    patch.object(renew.ssl, 'PEM_cert_to_DER_cert', return_value=b'der'), \
                    patch.object(renew.subprocess, 'check_output', return_value=b'PUBLIC'), \
                    patch.object(renew, 'wait_for_binding', side_effect=[RuntimeError('failed VIP'), None]):
                with self.assertRaisesRegex(RuntimeError, 'restored'):
                    renew.main()
            changes = [kwargs['Certificates.1.CertificateId'] for action, kwargs in calls if action == 'UpdateListenerAttribute']
            self.assertEqual(changes, ['123-cn-hangzhou', 'old'])


if __name__ == '__main__':
    unittest.main()
