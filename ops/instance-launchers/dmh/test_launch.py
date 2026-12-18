import unittest

from run import build_web_command, extra_trusted_hosts


class LaunchCommandTests(unittest.TestCase):
    def test_public_url_without_extra_trusted_hosts(self):
        self.assertEqual(
            build_web_command('/dsh/bin.js', '127.0.0.1', 3096, 'https://dsh.example/'),
            ['node', '/dsh/bin.js', 'web', '--no-open', '--host', '127.0.0.1', '--port', '3096',
             '--public-url', 'https://dsh.example/', '--trusted-host', 'dsh.example'],
        )

    def test_public_url_keeps_explicit_private_aliases(self):
        hosts = extra_trusted_hosts(' private.example, , private.example:443 ')
        command = build_web_command('/dsh/bin.js', '127.0.0.1', 3096,
                                    'https://dsh.example/', extra_hosts=hosts)
        self.assertEqual(command[-6:], ['--trusted-host', 'dsh.example',
                                        '--trusted-host', 'private.example',
                                        '--trusted-host', 'private.example:443'])
        self.assertEqual(extra_trusted_hosts(''), [])


if __name__ == '__main__':
    unittest.main()
