import asyncio
import importlib.util
import os
from pathlib import Path
import tempfile
import time
import unittest
from aiohttp import ClientSession, CookieJar, WSMsgType, web
from aiohttp.test_utils import TestClient, TestServer

spec = importlib.util.spec_from_file_location('viewer', Path(__file__).with_name('server.py'))
viewer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(viewer)


class ProtocolTests(unittest.TestCase):
    def test_only_bounded_input_instructions_are_accepted(self):
        self.assertTrue(viewer.validate_input('3.key,5.65507,1.1;5.mouse,2.10,2.20,1.0;'))
        self.assertTrue(viewer.validate_input('4.sync,3.123;'))
        for message in ('6.select,3.rdp;', '7.connect,4.HOST;', '4.blob,1.1,3.abc;', '3.key,99999999.x;', '3.key', 'x.key;', '3.key,1.1,1.1;x'):
            self.assertFalse(viewer.validate_input(message), message)

    def test_complete_instructions_end_buffers_partial_and_handles_multibyte(self):
        self.assertEqual(viewer.complete_instructions_end(''), 0)
        self.assertEqual(viewer.complete_instructions_end('4.sync,3.123;'), 13)
        # Complete first instruction followed by partial second instruction at various split points.
        first = '4.sync,3.123;'
        second = '4.blob,1.0,6.abcdef;'
        for cut in range(1, len(second)):
            self.assertEqual(viewer.complete_instructions_end(first + second[:cut]), len(first), f'cut={cut}')
        self.assertEqual(viewer.complete_instructions_end(first + second), len(first) + len(second))
        # Element lengths count Unicode code points, matching Guacamole.Parser.
        uni = '4.name,3.äöü;'
        self.assertEqual(viewer.complete_instructions_end(uni[:-1]), 0)
        self.assertEqual(viewer.complete_instructions_end(uni), len(uni))
        for invalid in ('x.sync;', '.sync;', '4.sync:3.123;', '123456789.x;'):
            with self.assertRaises(ValueError):
                viewer.complete_instructions_end(invalid)

    def test_config_is_data_not_shell(self):
        import tempfile
        with tempfile.TemporaryDirectory() as directory:
            p = Path(directory) / 'config'
            p.write_text("A='hello world'\nB='$(do-not-run)'\n# comment\n")
            self.assertEqual(viewer.read_config(p), {'A': 'hello world', 'B': '$(do-not-run)'})


class GatewayTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.gateway = viewer.Gateway.__new__(viewer.Gateway)
        self.gateway.tickets = {'id': dict(token='secret-link', name='test-vm', expires=time.monotonic() + 60, active=False)}
        self.gateway.local = False
        self.gateway.api_url = 'https://trusted-host:7462'
        self.gateway.config = {'CONSTRUCT_VMCONNECT_CERT_FINGERPRINT': 'sha256:trusted-fingerprint'}
        self.calls, self.params = [], {}
        self.ended = asyncio.Event()
        self.protocol = 'rdp'
        self.host_connection = dict(username='vm-only-user', password='PRIVATE-HOST-PASSWORD', domain='HOST', vmId='native-id', certificateFingerprint='sha256:trusted-fingerprint')
        self.guacd_error = False
        self.guacd_stream = None
        self.browser_input = None

        async def host_api(method, path):
            self.calls.append((method, path))
            if path.endswith('/connection'):
                return dict(self.host_connection)
            if path.endswith('/sessions'):
                return dict(sessionId='host-session')
            return {}
        self.gateway.api = host_api

        async def guacd(reader, writer):
            try:
                selected = await viewer.read_instruction(reader)
                self.assertEqual(selected, ['select', self.protocol])
                names = ['VERSION_1_5_0', 'hostname', 'port', 'password', 'preconnection-blob', 'cert-fingerprints', 'security', 'username', 'domain']
                writer.write(viewer.instruction('args', *names)); await writer.drain()
                for unused in range(4):
                    await viewer.read_instruction(reader)
                values = await viewer.read_instruction(reader)
                self.params.update(zip(names, values[1:]))
                writer.write(viewer.instruction('error', 'PRIVATE-HOST-PASSWORD') if self.guacd_error else viewer.instruction('ready', 'connection-id'))
                if self.guacd_stream is not None:
                    await self.guacd_stream(writer)
                else:
                    writer.write(viewer.instruction('sync', '123'))
                    await writer.drain()
                self.browser_input = await reader.read()
            except asyncio.IncompleteReadError:
                pass  # Invalid host connection data is rejected before select.
            finally:
                writer.close()
                await writer.wait_closed()
                self.ended.set()
        self.daemon = await asyncio.start_server(guacd, '127.0.0.1', 0)
        self.gateway.guacd_host = '127.0.0.1'
        self.gateway.guacd_port = self.daemon.sockets[0].getsockname()[1]
        app = web.Application(middlewares=[viewer.headers])
        app.router.add_post('/redeem', self.gateway.redeem)
        app.router.add_get('/ws/{ident}', self.gateway.websocket)
        app.router.add_get('/ws/{ident}/status', self.gateway.status)
        self.client = TestClient(TestServer(app), cookie_jar=CookieJar(unsafe=True))
        await self.client.start_server()
        self.origin = str(self.client.make_url('/')).rstrip('/')

    async def test_disabled_host_refuses_link_before_issuing_a_ticket(self):
        async def disabled_api(method, path):
            return {'interactive': 'unsupported', 'interactiveReason': 'Browser console is disabled on this host.'}
        self.gateway.api = disabled_api
        class Request:
            async def json(self):
                return {'name': 'test-vm', 'minutes': 5}
        with self.assertRaises(web.HTTPConflict) as failure:
            await self.gateway.mint(Request())
        self.assertIn('disabled on this host', failure.exception.text)
        self.assertEqual(['id'], list(self.gateway.tickets))

    async def asyncTearDown(self):
        await self.client.close()
        self.daemon.close()
        await self.daemon.wait_closed()

    async def redeem(self):
        return await self.client.post('/redeem', headers={'Origin': self.origin}, json={'ticket': 'id.secret-link'})

    async def test_redeem_requires_ticket_and_same_origin(self):
        wrong_origin = await self.client.post('/redeem', headers={'Origin': 'https://attacker'}, json={'ticket': 'id.secret-link'})
        self.assertEqual(wrong_origin.status, 403)
        wrong_ticket = await self.client.post('/redeem', headers={'Origin': self.origin}, json={'ticket': 'id.wrong'})
        self.assertEqual(wrong_ticket.status, 410)
        result = await self.redeem()
        self.assertEqual(result.status, 200)
        self.assertNotIn('secret-link', await result.text())
        self.assertTrue(result.cookies['console-ticket']['httponly'])
        self.assertEqual(result.cookies['console-ticket']['path'], '/ws/id')
        self.assertEqual(self.calls, [])

    async def test_display_input_and_disconnect_keep_credentials_out_of_browser(self):
        await self.redeem()
        ws = await self.client.ws_connect('/ws/id', protocols=['guacamole'], headers={'Origin': self.origin})
        first = await ws.receive(timeout=2)
        display = await ws.receive(timeout=2)
        self.assertEqual(first.data, '0.,13.connection-id;')
        self.assertIn('sync', display.data)
        self.assertNotIn('PASSWORD', first.data + display.data)
        self.assertEqual(self.params['password'], 'PRIVATE-HOST-PASSWORD')
        self.assertEqual(self.params['hostname'], self.host_connection.get('host', 'trusted-host'))
        self.assertEqual(self.params['port'], str(self.host_connection.get('port', 2179)))
        if self.protocol == 'rdp':
            self.assertEqual(self.params['preconnection-blob'], 'native-id')
        else:
            for key in ('preconnection-blob', 'cert-fingerprints', 'security', 'username', 'domain'):
                self.assertEqual(self.params[key], '')
        await ws.send_str('3.key,2.65,1.1;')
        await ws.send_str('0.,4.ping,3.123;')
        self.assertEqual((await ws.receive(timeout=2)).data, '0.,4.ping,3.123;')
        await ws.close()
        await asyncio.wait_for(self.ended.wait(), 2)
        await asyncio.sleep(.02)
        self.assertIn(('DELETE', '/api/v1/vms/test-vm/console/sessions/host-session'), self.calls)
        self.assertFalse(self.gateway.tickets['id']['active'])
        self.assertIn(b'3.key,2.65,1.1;', self.browser_input)

    async def test_connection_status_requires_the_ticket_cookie_and_redacts_failures(self):
        response = await self.client.get('/ws/id/status')
        self.assertEqual(response.status, 410)
        await self.redeem()

        async def broken_api(method, path):
            raise RuntimeError('PRIVATE-HOST-PASSWORD and other internal details')
        self.gateway.api = broken_api
        ws = await self.client.ws_connect('/ws/id', protocols=['guacamole'], headers={'Origin': self.origin})
        failure = await ws.receive(timeout=2)
        self.assertIn('Creating a console session', failure.data)
        self.assertNotIn('PRIVATE', failure.data)
        status = await (await self.client.get('/ws/id/status')).json()
        self.assertIn('Creating a console session', status['error'])
        self.assertNotIn('PRIVATE', str(status))
        await ws.close()

    async def test_connection_refusal_reports_host_authorization_and_cleans_up_session(self):
        host_api = self.gateway.api

        async def refused_api(method, path):
            if path.endswith('/connection'):
                raise viewer.HostApiError(403)
            return await host_api(method, path)

        self.gateway.api = refused_api
        await self.redeem()
        ws = await self.client.ws_connect('/ws/id', protocols=['guacamole'], headers={'Origin': self.origin})
        failure = await ws.receive(timeout=2)
        self.assertIn('Host returned HTTP 403', failure.data)
        self.assertIn('Requesting console access from the host', failure.data)
        self.assertNotIn('Waiting for Windows', failure.data)
        await ws.close()
        await asyncio.sleep(.02)
        self.assertIn(('DELETE', '/api/v1/vms/test-vm/console/sessions/host-session'), self.calls)
        self.assertEqual(self.params, {})

    async def test_expired_ticket_cannot_connect_or_start_a_host_session(self):
        await self.redeem()
        self.gateway.tickets['id']['expires'] = time.monotonic() - 1
        response = await self.client.get('/ws/id', headers={'Origin': self.origin})
        self.assertEqual(response.status, 410)
        self.assertEqual(self.calls, [])

    async def test_hard_expiry_closes_an_existing_stream(self):
        await self.redeem()
        self.gateway.tickets['id']['expires'] = time.monotonic() + .1
        ws = await self.client.ws_connect('/ws/id', protocols=['guacamole'], headers={'Origin': self.origin})
        await ws.receive(timeout=2)
        await ws.receive(timeout=2)
        self.assertEqual((await ws.receive(timeout=2)).type, WSMsgType.CLOSE)
        self.assertIn(('DELETE', '/api/v1/vms/test-vm/console/sessions/host-session'), self.calls)

    async def test_split_display_instruction_is_not_interleaved_with_ping_reply(self):
        first_sent = asyncio.Event()
        send_second = asyncio.Event()
        blob = viewer.instruction('blob', '0', 'A' * 100)
        split = len(blob) // 2

        async def stream(writer):
            writer.write(viewer.instruction('sync', '123') + blob[:split])
            await writer.drain()
            first_sent.set()
            await asyncio.wait_for(send_second.wait(), 2)
            writer.write(blob[split:] + viewer.instruction('sync', '124'))
            await writer.drain()

        self.guacd_stream = stream
        await self.redeem()
        ws = await self.client.ws_connect('/ws/id', protocols=['guacamole'], headers={'Origin': self.origin})
        try:
            self.assertEqual((await ws.receive(timeout=2)).data, '0.,13.connection-id;')
            # The complete sync instruction arrives immediately; the partial blob stays buffered.
            first_display = (await ws.receive(timeout=2)).data
            self.assertEqual(first_display, '4.sync,3.123;')
            await asyncio.wait_for(first_sent.wait(), 2)
            # A ping reply while the blob is half-received must arrive as its own complete frame, never inside the blob.
            await ws.send_str('0.,4.ping,3.777;')
            ping_reply = (await ws.receive(timeout=2)).data
            self.assertEqual(ping_reply, '0.,4.ping,3.777;')
            send_second.set()
            rest = (await ws.receive(timeout=2)).data
            self.assertEqual(rest, blob.decode() + '4.sync,3.124;')
            # Every frame sent to the browser is composed exclusively of complete instructions.
            for frame in (first_display, ping_reply, rest):
                self.assertEqual(viewer.complete_instructions_end(frame), len(frame))
        finally:
            send_second.set()
            await ws.close()
        await asyncio.wait_for(self.ended.wait(), 2)

    async def test_protocol_configuration_injection_closes_the_connection(self):
        await self.redeem()
        ws = await self.client.ws_connect('/ws/id', protocols=['guacamole'], headers={'Origin': self.origin})
        await ws.receive(timeout=2)
        await ws.receive(timeout=2)
        await ws.send_str('6.select,3.ssh;')
        self.assertEqual((await ws.receive(timeout=2)).type, WSMsgType.CLOSE)


class VncGatewayTests(GatewayTests):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.protocol = 'vnc'
        self.host_connection = dict(protocol='vnc', host='pve-node', port=5907, password='PRIVATE-HOST-PASSWORD',
                               username='', domain='', vmId='101', certificateFingerprint='')

    async def test_vnc_failure_uses_vnc_phase_and_redacts_daemon_output(self):
        self.guacd_error = True
        await self.redeem()
        ws = await self.client.ws_connect('/ws/id', protocols=['guacamole'], headers={'Origin': self.origin})
        failure = await ws.receive(timeout=2)
        self.assertIn('Connecting to the VM display on the host (VNC)', failure.data)
        self.assertNotIn('PRIVATE', failure.data)
        status = await (await self.client.get('/ws/id/status')).json()
        self.assertNotIn('PRIVATE', str(status))
        await ws.close()

    async def test_invalid_endpoint_or_unknown_protocol_is_rejected_and_session_removed(self):
        original = dict(self.host_connection)
        for change in ({'port': 0}, {'port': True}, {'port': 65536}, {'host': ''}, {'protocol': 'ssh'}):
            self.host_connection = {**original, **change}
            self.ended.clear()
            await self.redeem()
            ws = await self.client.ws_connect('/ws/id', protocols=['guacamole'], headers={'Origin': self.origin})
            self.assertIn('Connection failed', (await ws.receive(timeout=2)).data)
            await ws.close()
            await asyncio.wait_for(self.ended.wait(), 2)
            await asyncio.sleep(.02)
            self.assertFalse(self.gateway.tickets['id']['active'])
        self.assertEqual(5, self.calls.count(('DELETE', '/api/v1/vms/test-vm/console/sessions/host-session')))
        self.assertEqual(self.params, {})

    async def test_cli_and_panel_buttons_reach_vnc_gateway_through_real_opener(self):
        root = Path(__file__).resolve().parent.parent
        control = web.Application()
        control.router.add_post('/tickets', self.gateway.mint)
        runner = web.AppRunner(control)
        await runner.setup()
        try:
            with tempfile.TemporaryDirectory(prefix='construct-console-e2e-') as directory:
                directory = Path(directory)
                socket = directory / 'control.sock'
                await web.UnixSite(runner, str(socket)).start()
                config = directory / 'config.env'
                config.write_text("CONSTRUCT_INSTANCE_NAME='test-vm'\n")
                opener = directory / 'open.py'
                # Replace only machine-specific socket/exposure paths. CLI argument parsing,
                # opener, tickets, WebSocket, protocol handshake, and input are the real code.
                opener.write_text(f'''
import asyncio, importlib.util, sys
sys.path.insert(0, {str(root / 'console-viewer')!r})
spec = importlib.util.spec_from_file_location('console_opener', {str(root / 'console-viewer/open.py')!r})
opener = importlib.util.module_from_spec(spec)
spec.loader.exec_module(opener)
connector = opener.UnixConnector
opener.UnixConnector = lambda path: connector(path={str(socket)!r})
opener.read_config = lambda path: {{}}
opener.expose_viewer = lambda port: {self.origin!r}
sys.exit(asyncio.run(opener.main()))
''')
                env = {key: value for key, value in os.environ.items() if not key.startswith('CONSTRUCT_')}
                env.update(CONFIG_FILE=str(config), CONSTRUCT_CONSOLE_OPENER=str(opener),
                           PATH=str(root / 'bin') + os.pathsep + env['PATH'])
                # The guest's CLI; the old VS Code panel's console clients went with the thin extension.
                commands = [
                    ['bash', str(root / 'bin/construct'), 'vm', 'console', 'self', '--web'],
                ]
                for command in commands:
                    self.ended.clear()
                    process = await asyncio.create_subprocess_exec(*command, env=env,
                        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
                    try:
                        stdout, stderr = await asyncio.wait_for(process.communicate(), 10)
                    finally:
                        if process.returncode is None:
                            process.kill()
                            await process.wait()
                    self.assertEqual(process.returncode, 0, stderr.decode())
                    self.assertNotIn(b'PRIVATE', stdout + stderr)
                    link = stdout.decode().strip()
                    self.assertTrue(link.startswith(self.origin + '/#'))
                    fragment = link.split('#')[1]
                    ident = fragment.split('.')[0]
                    redeemed = await self.client.post('/redeem', headers={'Origin': self.origin}, json={'ticket': fragment})
                    self.assertEqual(redeemed.status, 200)
                    ws = await self.client.ws_connect('/ws/' + ident, protocols=['guacamole'], headers={'Origin': self.origin})
                    self.assertEqual((await ws.receive(timeout=2)).data, '0.,13.connection-id;')
                    self.assertIn('sync', (await ws.receive(timeout=2)).data)
                    self.assertEqual(self.params['hostname'], 'pve-node')
                    self.assertEqual(self.params['port'], '5907')
                    await ws.send_str('3.key,2.65,1.1;')
                    await ws.close()
                    await asyncio.wait_for(self.ended.wait(), 2)
                    self.assertIn(b'3.key,2.65,1.1;', self.browser_input)
        finally:
            await runner.cleanup()


class LocalGatewayTests(unittest.IsolatedAsyncioTestCase):
    # Reuse the real fake guacd server and aiohttp client, without inheriting remote assertions.
    asyncSetUp = GatewayTests.asyncSetUp
    asyncTearDown = GatewayTests.asyncTearDown
    redeem = GatewayTests.redeem

    def connection(self):
        return dict(vmId='11111111-2222-3333-4444-555555555555', username='cvltest', domain='HOST',
                    password='PRIVATE-LOCAL-PASSWORD', certificateFingerprint='sha256:' + ':'.join(['ab'] * 32), hostAddress='192.168.1.1')

    async def test_local_mint_validation_and_service_rejection(self):
        import json
        class Request:
            def __init__(self, body): self.body = body
            async def json(self): return self.body
        body = {'name': 'test-vm', 'minutes': 5, 'connection': self.connection()}
        with self.assertRaises(web.HTTPBadRequest):
            await self.gateway.mint(Request(body))
        self.gateway.local = True
        for connection in (None, {}, *[{**self.connection(), key: 'invalid'} for key in ('vmId', 'certificateFingerprint', 'hostAddress')],
                           *[{**self.connection(), key: ''} for key in ('username', 'password', 'domain')]):
            with self.assertRaises(web.HTTPBadRequest):
                await self.gateway.mint(Request({**body, 'connection': connection}))
        first = json.loads((await self.gateway.mint(Request(body))).text)
        second = json.loads((await self.gateway.mint(Request(body))).text)
        self.assertNotEqual(first['fragment'], second['fragment'])
        self.assertEqual(self.calls, [])
        self.assertNotIn('PASSWORD', str(first))
        gateway = viewer.Gateway({}, '/does/not/exist')
        self.assertTrue(gateway.local)
        self.assertIsNone(gateway.api_ssl)

    async def test_local_stream_reconnect_expiry_and_secret_exclusion(self):
        self.gateway.local = True
        ticket = self.gateway.tickets['id']
        ticket['connection'] = self.connection()
        await self.redeem()
        for attempt in range(2):
            self.ended.clear()
            if attempt: ticket['expires'] = time.monotonic() + .1
            ws = await self.client.ws_connect('/ws/id', protocols=['guacamole'], headers={'Origin': self.origin})
            first = await ws.receive(timeout=2)
            display = await ws.receive(timeout=2)
            self.assertNotIn('PRIVATE', str(first.data) + str(display.data))
            self.assertEqual(self.params['password'], 'PRIVATE-LOCAL-PASSWORD')
            self.assertEqual(self.params['hostname'], '192.168.1.1')
            self.assertEqual(self.params['preconnection-blob'], self.connection()['vmId'])
            status = await (await self.client.get('/ws/id/status')).text()
            self.assertNotIn('PRIVATE', status)
            if attempt: self.assertEqual((await ws.receive(timeout=2)).type, WSMsgType.CLOSE)
            await ws.close()
            await asyncio.wait_for(self.ended.wait(), 2)
            await asyncio.sleep(.02)
            self.assertFalse(ticket['active'])
        self.assertEqual(self.calls, [])
        self.assertEqual(ticket['connection'], self.connection())



if __name__ == '__main__':
    unittest.main()
